export type HtmlAssetKind = "image" | "media" | "text";

export type HtmlAssetLoader = (asset: { path: string; kind: HtmlAssetKind }) => Promise<string | null>;

export const DOCUMENT_ASSET_LIMITS = {
  maxDocumentBytes: 2 * 1024 * 1024,
  maxAssets: 64,
  maxPerPublish: 256,
} as const;

const MAX_ASSETS = DOCUMENT_ASSET_LIMITS.maxAssets;
const MAX_EMBEDDED_CHARS = 48 * 1024 * 1024;
const CONCURRENCY = 4;

type Visit = (start: number, end: number, value: string) => void;
type Reference = { start: number; end: number; ref: string };
type Slot = Reference & {
  kind: HtmlAssetKind;
  mode: "attribute" | "css" | "js" | "link" | "style" | "script";
  // For external scripts and sheets the replacement covers the element, not its URL.
  element?: { start: number; end: number; open: string };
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
  rootDocumentPath = documentPath,
): string | null => {
  const decoded = decodeRef(ref.trim());
  if (!decoded || /^[\\/]/u.test(decoded) || /[:\u0000-\u001f\u007f]/u.test(decoded)) return null;
  const slash = Math.max(rootDocumentPath.lastIndexOf("/"), rootDocumentPath.lastIndexOf("\\"));
  if (slash < 0) return null;
  const folder = rootDocumentPath.slice(0, slash + 1);
  if (!documentPath.startsWith(folder)) return null;
  const parts = documentPath.slice(folder.length).split(/[\\/]/u);
  parts.pop();
  if (parts.some((part) => !part || part.startsWith("."))) return null;
  for (const segment of decoded.split(/[\\/]/u)) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    if (segment.startsWith(".")) return null;
    parts.push(segment);
  }
  if (!parts.length || /(?:^|[\\/])\.{0,2}$/u.test(decoded)) return null;
  return folder + parts.join(rootDocumentPath[slash]!);
};

// Return URL spans, not whole attributes. Rewriters need to keep the other
// srcset candidates, CSS syntax, and (for Views) the original source offsets.
export const srcsetAssetRefs = (value: string, visit?: Visit): string[] => {
  const refs: string[] = [];
  const candidate = /[^\s,]\S*/gu;
  let match: RegExpExecArray | null;
  while ((match = candidate.exec(value))) {
    let length = match[0].length;
    while (match[0][length - 1] === ",") length--;
    const ref = match[0].slice(0, length);
    refs.push(ref);
    visit?.(match.index, match.index + ref.length, ref);
    // Commas *within* the URL are legal (in particular for data: images).
    if (ref.length === match[0].length) {
      const comma = value.indexOf(",", candidate.lastIndex);
      if (comma < 0) break;
      candidate.lastIndex = comma + 1;
    }
  }
  return refs;
};

export const cssAssetRefs = (css: string, visit?: Visit): string[] => {
  const refs: string[] = [];
  // Consume comments and bare strings too: content: "url(...)" isn't a request.
  const tokens =
    /\/\*[\s\S]*?(?:\*\/|$)|(?:\burl\(\s*|@import\s+(?=['"]))("[^"\n]*"|'[^'\n]*'|[^\s"'()]+)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/giu;
  for (const match of css.matchAll(tokens)) {
    const token = match[1];
    if (!token || token.includes("\\")) continue;
    const quoted = /^['"]/u.test(token);
    const end = match.index! + match[0].length;
    if (!match[0].startsWith("@") && !/^\s*\)/u.test(css.slice(end))) continue;
    const ref = quoted ? token.slice(1, -1) : token;
    if (!ref) continue;
    refs.push(ref);
    visit?.(end - token.length + Number(quoted), end - Number(quoted), ref);
  }
  return refs;
};

const mediaKind = (ref: string): HtmlAssetKind =>
  /\.(?:mp4|m4v|webm|mov|mp3|wav|ogg|m4a|flac)$/iu.test(decodeRef(ref)) ? "media" : "image";

const cssSlots = (css: string, add: (slot: Slot) => void, offset = 0) => {
  cssAssetRefs(css, (start, end, ref) => {
    add({ start: start + offset, end: end + offset, ref, kind: mediaKind(ref), mode: "css" });
  });
};

// Deliberately narrow: no eval, concatenation, template expansion, or harvesting
// filenames from arbitrary strings. External scripts resolve against the page.
const scriptSlots = (js: string, add: (slot: Slot) => void, offset = 0) => {
  const tokens =
    /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/gu;
  for (const match of js.matchAll(tokens)) {
    const token = match[0];
    if (token.startsWith("/") || token.includes("\\") || token.includes("${")) continue;
    const start = match.index!;
    const before = js.slice(Math.max(0, start - 96), start);
    const after = js.slice(start + token.length);
    if (/\.\s*(?:src|poster)\s*=\s*$/u.test(before)) {
      if (!/^[ \t]*(?:[;,)}\]\r\n]|$)/u.test(after)) continue;
    } else if (
      /(?:\bnew\s+Audio\s*\(|\.setAttribute\(\s*(?:"(?:src|poster)"|'(?:src|poster)')\s*,)\s*$/u.test(before)
    ) {
      if (!/^\s*\)/u.test(after)) continue;
    } else continue;
    const ref = token.slice(1, -1);
    if (
      !/\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|mp4|m4v|webm|mov|mp3|wav|ogg|m4a|flac)$/iu.test(
        decodeRef(ref),
      )
    )
      continue;
    add({
      start: offset + start + 1,
      end: offset + start + token.length - 1,
      ref,
      kind: mediaKind(ref),
      mode: "js",
    });
  }
};

const decodeAttribute = (value: string) =>
  value.replace(/&(?:amp|quot|apos|lt|gt|#\d+|#x[\da-f]+);/giu, (entity) => {
    const name = entity.slice(1, -1).toLowerCase();
    if (name.startsWith("#")) {
      const n = name[1] === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : entity;
    }
    return ({ amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" } as Record<string, string>)[name]!;
  });

const attributesOf = (tag: string, offset: number) => {
  const attrs = new Map<string, Reference>();
  const pattern = /\s([^\s=/>]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/gu;
  for (const match of tag.matchAll(pattern)) {
    const name = match[1]!.toLowerCase();
    if (attrs.has(name)) continue;
    const token = match[2] ?? "";
    const end = offset + match.index! + match[0].length;
    const quote = Number(/^['"]/u.test(token));
    attrs.set(name, {
      start: end - token.length + quote,
      end: end - quote,
      ref: quote ? token.slice(1, -1) : token,
    });
  }
  return attrs;
};

const scanHtml = (html: string, add: (slot: Slot) => void, scriptBody?: Visit) => {
  const tags = /<!--[\s\S]*?(?:-->|$)|<([a-z][\w:.-]*)(?=[\s/>])(?:[^'"<>]|"[^"]*"|'[^']*')*>/giu;
  let match: RegExpExecArray | null;
  let hasBase = false;
  while ((match = tags.exec(html))) {
    if (!match[1]) continue;
    const name = match[1].toLowerCase();
    const open = match[0];
    const attrs = attributesOf(open, match.index);
    const element = { start: match.index, end: tags.lastIndex, open };
    const put = (attr: string, kind: HtmlAssetKind, mode: Slot["mode"] = "attribute") => {
      const span = attrs.get(attr);
      if (!span?.ref) return;
      add({
        ...span,
        ref: decodeAttribute(span.ref),
        kind,
        mode,
        element: mode === "script" || mode === "style" ? element : undefined,
      });
    };
    if (name === "base" && !/^(?:\.\/?|)$/u.test(attrs.get("href")?.ref.trim() ?? "")) hasBase = true;
    const style = attrs.get("style");
    if (style)
      cssSlots(
        style.ref,
        (slot) => add({ ...slot, ref: decodeAttribute(slot.ref), mode: "attribute" }),
        style.start,
      );
    if (name === "img" || name === "source") {
      put("src", name === "img" ? "image" : mediaKind(attrs.get("src")?.ref ?? ""));
      const set = attrs.get("srcset");
      if (set)
        srcsetAssetRefs(set.ref, (start, end, ref) =>
          add({
            start: start + set.start,
            end: end + set.start,
            ref: decodeAttribute(ref),
            kind: "image",
            mode: "attribute",
          }),
        );
    } else if (name === "video" || name === "audio") {
      if (name === "video") put("poster", "image");
      put("src", "media");
    } else if (name === "image") {
      put(attrs.has("src") ? "src" : attrs.has("href") ? "href" : "xlink:href", "image");
    } else if (name === "a" || name === "area") {
      const href = attrs.get("href")?.ref ?? "";
      put("href", mediaKind(href), "link");
    } else if (name === "link") {
      const rel = attrs
        .get("rel")
        ?.ref.split(/\s+/u)
        .map((x) => x.toLowerCase());
      if (rel?.includes("stylesheet")) put("href", "text", "style");
      else if (rel?.includes("icon")) put("href", "image");
    }
    if (!/^(?:script|style|textarea|title|xmp|iframe|noembed|noscript)$/u.test(name)) continue;
    const close = new RegExp(`</${name}\\s*>`, "ig");
    const start = tags.lastIndex;
    close.lastIndex = start;
    const end = close.exec(html)?.index ?? html.length;
    tags.lastIndex = close.lastIndex || html.length;
    const body = html.slice(start, end);
    if (name === "style") cssSlots(body, add, start);
    if (
      name === "script" &&
      /^(?:|module|(?:application|text)\/(?:java|ecma)script)$/iu.test(attrs.get("type")?.ref.trim() ?? "")
    ) {
      if (attrs.has("src")) {
        element.end = tags.lastIndex;
        put("src", "text", "script");
      } else scriptBody?.(start, end, body);
    }
  }
  return hasBase;
};

export const htmlAssetRefs = (html: string, visit?: Visit, scriptBody?: Visit): string[] => {
  const slots: Slot[] = [];
  const hasBase = scanHtml(html, (slot) => slots.push(slot), scriptBody);
  const refs: string[] = [];
  for (const { start, end, ref } of slots.sort((a, b) => a.start - b.start)) {
    if (hasBase && !/^[a-z][a-z0-9+.-]*:/iu.test(ref.trim())) continue;
    refs.push(ref);
    visit?.(start, end, ref);
  }
  return refs;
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

const extensionOf = (filePath: string) => /\.([a-z0-9]+)$/iu.exec(filePath)?.[1]?.toLowerCase() ?? "";

export const isAssetDocumentPath = (filePath: string): boolean =>
  /\.(?:html?|mdx?|markdown)$/iu.test(filePath);

export const isDocumentAssetPath = (filePath: string): boolean =>
  DOCUMENT_ASSET_EXTENSIONS.has(extensionOf(filePath));

export const isDocumentFolderAsset = (documentPath: string, assetPath: string): boolean => {
  return (
    /\.(?:html?|mdx?)$/iu.test(documentPath) &&
    isDocumentAssetPath(assetPath) &&
    insideFolder(documentPath, assetPath)
  );
};

const insideFolder = (documentPath: string, assetPath: string) => {
  const slash = Math.max(documentPath.lastIndexOf("/"), documentPath.lastIndexOf("\\"));
  if (slash < 0) return false;
  const folder = documentPath.slice(0, slash + 1);
  if (!assetPath.startsWith(folder)) return false;
  const rest = assetPath.slice(folder.length).split(/[\\/]/u);
  return rest.every(
    (segment) => segment !== "" && !segment.startsWith(".") && !/[:\u0000-\u001f\u007f]/u.test(segment),
  );
};

// A link is stronger evidence than folder membership. Never widen the older
// folder-based grants just because a Markdown hyperlink may point to a PDF.
export const isReferencedDocumentAsset = (documentPath: string, assetPath: string) =>
  isAssetDocumentPath(documentPath) &&
  insideFolder(documentPath, assetPath) &&
  (isDocumentAssetPath(assetPath) ||
    /\.(?:pdf|docx?|dotx|xlsx?|xlsm|pptx?|key|pages|numbers|odt|ods|odp|rtf|epub|mdx?|markdown|html?|csv|tsv|ics|vcf|eml|txt|text|json|zip|glb|gltf)$/iu.test(
      assetPath,
    ));

const findAssetSlots = (html: string): Slot[] => {
  const slots: Slot[] = [];
  const add = (slot: Slot) => slots.push(slot);
  const hasBase = scanHtml(html, add, (start, _, js) => scriptSlots(js, add, start));
  // Do not reinterpret URLs based on some other host or folder as local files.
  return hasBase ? [] : slots.sort((a, b) => a.start - b.start);
};

const resolveSlot = (slot: Slot, base: string, documentPath: string) => {
  const path = resolveRelativeHtmlAsset(base, slot.ref, documentPath);
  if (!path) return null;
  if (slot.mode === "link") return isReferencedDocumentAsset(documentPath, path) ? path : null;
  if (slot.mode === "style") return /\.css$/iu.test(path) ? path : null;
  if (slot.mode === "script") return /\.m?js$/iu.test(path) ? path : null;
  return isDocumentAssetPath(path) ? path : null;
};

const pathsOf = (slots: Slot[], base: string, documentPath = base) => {
  const paths = new Set<string>();
  for (const slot of slots) {
    const path = resolveSlot(slot, base, documentPath);
    if (path) paths.add(path);
    if (paths.size >= MAX_ASSETS) break;
  }
  return [...paths];
};

export const relativeHtmlAssetPaths = (html: string, documentPath: string): string[] =>
  pathsOf(findAssetSlots(html), documentPath);

export const relativeCssAssetPaths = (
  css: string,
  stylesheetPath: string,
  documentPath = stylesheetPath,
): string[] => {
  const slots: Slot[] = [];
  cssSlots(css, (slot) => slots.push(slot));
  return pathsOf(slots, stylesheetPath, documentPath);
};

export const relativeScriptAssetPaths = (js: string, documentPath: string): string[] => {
  const slots: Slot[] = [];
  scriptSlots(js, (slot) => slots.push(slot));
  return pathsOf(slots, documentPath);
};

// Mask, don't delete: readers need exact source offsets to rewrite just the
// destination, preserving titles, labels, descriptors and reference syntax.
const mask = (text: string) => text.replace(/[^\r\n]/g, " ");

const withoutMarkdownCode = (markdown: string) => {
  let fence: string | undefined;
  return markdown
    .replace(/[^\r\n]+/gu, (line) => {
      const content = line.replace(/^(?: {0,3}>[ \t]?)+/u, "");
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(content);
      if (fence) {
        if (marker?.[1]?.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
        return mask(line);
      }
      if (marker) fence = marker[1];
      return marker || /^(?: {4}|\t)/u.test(content) ? mask(line) : line;
    })
    .replace(/<!--[\s\S]*?(?:-->|$)|(`+)[\s\S]*?\1/gu, mask);
};

const markdownSlots = (markdown: string): Slot[] => {
  const visible = withoutMarkdownCode(markdown);
  const slots = findAssetSlots(visible);
  const definitions = new Map<string, Reference>();
  const labelOf = (label: string) => label.trim().replace(/\s+/gu, " ").toLowerCase();
  const destination = (start: number, raw: string): Reference => ({
    start,
    end: start + raw.length,
    ref: decodeAttribute(raw.replace(/\\([()\\])/gu, "$1")),
  });
  const prose = visible
    .replace(
      /<(script|style|textarea|title|xmp|iframe|noembed|noscript)\b(?:[^'"<>]|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/\1\s*>|$)|<\/?(?:img|image|a|video|source|audio|link|div|span|p|section|body|html|picture|button|input|figure)(?=[\s/>])(?:[^'"<>]|"[^"]*"|'[^']*')*>/giu,
      mask,
    )
    .replace(
      /^( {0,3}\[([^\]\n]+)\]:[ \t]*)(?:<([^>\n]*)>|(\S+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^\n)]*\)))?[ \t]*$/gmu,
      (
        match: string,
        prefix: string,
        label: string,
        angled: string | undefined,
        bare: string,
        index: number,
      ) => {
        const id = labelOf(label);
        if (!definitions.has(id))
          definitions.set(
            id,
            destination(index + prefix.length + Number(angled !== undefined), angled ?? bare),
          );
        return mask(match);
      },
    );
  // Inline links and actually used reference definitions only. In particular,
  // never publish an unused definition or a filename mentioned in prose.
  const links =
    /(!?)\[([^\[\]\n]*)\](?:(\(\s*)(?:<([^>\n]*)>|((?:[^\s()<>\\]|\\.|\([^()\s]*\))+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^\n)]*\)))?\s*\)|\[([^\]\n]*)\])?/gu;
  // Parse images first so a linked thumbnail contributes both destinations.
  let remaining = prose;
  for (const image of [true, false]) {
    remaining = remaining.replace(
      links,
      (
        match: string,
        bang: string,
        label: string,
        prefix: string | undefined,
        angled: string | undefined,
        bare: string,
        reference: string | undefined,
        index: number,
      ) => {
        if (Boolean(bang) !== image || prose[index - 1] === "\\") return match;
        const span = prefix
          ? destination(
              index + bang.length + label.length + 2 + prefix.length + Number(angled !== undefined),
              angled ?? bare,
            )
          : definitions.get(labelOf(reference || label));
        if (!span?.ref) return match;
        slots.push({ ...span, kind: mediaKind(span.ref), mode: image ? "attribute" : "link" });
        return mask(match);
      },
    );
  }
  return slots.sort((a, b) => a.start - b.start);
};

export const markdownAssetRefs = (markdown: string, visit?: Visit): string[] => {
  const refs: string[] = [];
  let last = -1;
  for (const { start, end, ref } of markdownSlots(markdown)) {
    if (start === last) continue;
    last = start;
    refs.push(ref);
    visit?.(start, end, ref);
  }
  return refs;
};
export const relativeMarkdownImagePaths = (markdown: string, documentPath: string): string[] =>
  pathsOf(markdownSlots(markdown), documentPath);

const escapeAttribute = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/["'<>\s`]/gu, (c) => `&#${c.charCodeAt(0)};`);

const escapeUrl = (url: string) =>
  url.replace(/[()'"`<>\\\s$]/gu, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`);

export const embedRelativeHtmlAssets = async (
  html: string,
  documentPath: string,
  load: HtmlAssetLoader,
  signal?: AbortSignal,
): Promise<string> => {
  const slots = findAssetSlots(html);
  type Resource = { path: string; kind: HtmlAssetKind; content?: string; children?: Slot[] };
  const resources = new Map<string, Resource>();
  const targets = new Map<Slot, Resource>();
  const pending: Resource[] = [];
  const enqueue = (items: Slot[], base: string) => {
    for (const slot of items) {
      // Navigation is handled by the document reader, not a data-URL embed.
      if (slot.mode === "link") continue;
      const path = resolveSlot(slot, base, documentPath);
      if (!path) continue;
      const key = `${slot.kind}\0${path}`;
      let resource = resources.get(key);
      if (!resource) {
        if (resources.size >= MAX_ASSETS) continue;
        resource = { path, kind: slot.kind };
        resources.set(key, resource);
        pending.push(resource);
      }
      targets.set(slot, resource);
    }
  };
  enqueue(slots, documentPath);
  if (!resources.size) return html;
  let embeddedChars = 0;
  // Discover one further level of static references when inlining a stylesheet
  // or script. A shared queue dedupes reads and bounds the entire operation.
  let next = 0;
  const worker = async () => {
    while (!signal?.aborted && embeddedChars < MAX_EMBEDDED_CHARS) {
      if (next >= pending.length) return;
      const resource = pending[next++]!;
      const { path, kind } = resource;
      const content = await load({ path, kind }).catch(() => null);
      if (content === null || embeddedChars + content.length > MAX_EMBEDDED_CHARS) continue;
      embeddedChars += content.length;
      resource.content = content;
      if (kind !== "text" || content.length > DOCUMENT_ASSET_LIMITS.maxDocumentBytes) continue;
      const children: Slot[] = [];
      const sheet = /\.css$/iu.test(path);
      (sheet ? cssSlots : scriptSlots)(content, (slot) => children.push(slot));
      enqueue(children, sheet ? path : documentPath);
      resource.children = children;
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (signal?.aborted) return html;

  const deferred: string[] = [];
  let remaining = MAX_EMBEDDED_CHARS;
  const rewrite = (source: string, items: Slot[]): string => {
    let output = "";
    let cursor = 0;
    for (const slot of items) {
      const resource = targets.get(slot);
      const span = slot.element ?? slot;
      if (span.start < cursor || resource?.content === undefined || resource.content.length > remaining)
        continue;
      remaining -= resource.content.length;
      const value = resource.children ? rewrite(resource.content, resource.children) : resource.content;
      let replacement: string;
      if (slot.mode === "style") {
        replacement = `<style>${value.replace(/<\/style/giu, "<\\/style")}</style>`;
      } else if (slot.mode === "script" && slot.element) {
        const { open, start } = slot.element;
        const left = open.slice(0, slot.start - start);
        const quoted = /["']$/u.test(left);
        const inline =
          left.replace(/\s+src\s*=\s*["']?$/iu, "") + open.slice(slot.end - start + Number(quoted));
        replacement = `${inline}${value.replace(/<\/script/giu, "<\\/script")}</script>`;
        const attrs = attributesOf(open, 0);
        // Classic deferred scripts need the rest of the DOM to exist first.
        if (attrs.has("defer") && !/^module$/iu.test(attrs.get("type")?.ref.trim() ?? "")) {
          deferred.push(replacement);
          replacement = "";
        }
      } else {
        replacement = slot.mode === "attribute" ? escapeAttribute(value) : escapeUrl(value);
      }
      output += source.slice(cursor, span.start) + replacement;
      cursor = span.end;
    }
    return output + source.slice(cursor);
  };
  const output = rewrite(html, slots);
  if (!deferred.length) return output;
  const bodyEnd = output.search(/<\/body\s*>(?![\s\S]*<\/body\s*>)/iu);
  return bodyEnd < 0
    ? output + deferred.join("")
    : output.slice(0, bodyEnd) + deferred.join("") + output.slice(bodyEnd);
};

const MARKDOWN_IMAGE_RE =
  /(!\[[^\]\n]*\]\(\s*)(<[^>\n]*>|[^\s)<>]+)((?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\))/gu;

const markdownImageRef = (destination: string) =>
  destination.startsWith("<") ? destination.slice(1, -1) : destination;

export const rewriteRelativeMarkdownImages = async (
  markdown: string,
  documentPath: string,
  load: (path: string) => Promise<string | null>,
  signal?: AbortSignal,
): Promise<string> => {
  const paths = [
    ...new Set(
      [...markdown.matchAll(MARKDOWN_IMAGE_RE)].flatMap((match) => {
        const resolved = resolveRelativeHtmlAsset(documentPath, markdownImageRef(match[2]!));
        return resolved ? [resolved] : [];
      }),
    ),
  ].slice(0, MAX_ASSETS);
  if (paths.length === 0) return markdown;
  const loaded = new Map<string, string>();
  let next = 0;
  const worker = async () => {
    while (next < paths.length && !signal?.aborted) {
      const assetPath = paths[next++]!;
      const uri = await load(assetPath).catch(() => null);
      if (uri) loaded.set(assetPath, uri);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (signal?.aborted || loaded.size === 0) return markdown;
  return markdown.replace(
    MARKDOWN_IMAGE_RE,
    (whole, open: string, destination: string, close: string) => {
      const resolved = resolveRelativeHtmlAsset(documentPath, markdownImageRef(destination));
      const uri = resolved ? loaded.get(resolved) : undefined;
      return uri ? `${open}<${uri.replace(/[<>\n]/gu, encodeURIComponent)}>${close}` : whole;
    },
  );
};
