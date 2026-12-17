import { readDriveFile } from "@/features/cloud/CloudFileSource";
import { documentAssets } from "@/features/cloud/document-assets";
import { bytesToBase64 } from "@/host/base64";
import { readBackendAccountEpoch } from "@/platform/backend/backend-client";
import { embedRelativeHtmlAssets } from "@stella/contracts/html-relative-assets";

// This generation of iOS predates the frame-local native media server. Never
// put a bearer URL or a private file in a document that can execute code. A
// sandboxed static rendition gets no scripts, forms, nested frames or network.
const sandbox = (html: string) => {
  const policy = "default-src 'none'; img-src data:; media-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
  const child = `<meta http-equiv="Content-Security-Policy" content="${policy}">${html}`;
  const srcdoc = child.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;").replace(/</gu, "&lt;");
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><iframe sandbox="" style="position:fixed;inset:0;width:100%;height:100%;border:0" srcdoc="${srcdoc}"></iframe>`;
};

const types: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", avif: "image/avif",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg",
};

export async function embedOwnerDocument(html: string, path: string, signal: AbortSignal, published = false) {
  const epoch = readBackendAccountEpoch();
  const current = () => !signal.aborted && epoch === readBackendAccountEpoch();
  const assets = published ? await documentAssets(path, html, signal) : null;
  if ((published && !assets) || !current()) return html;
  let media = false;
  let remaining = 8 * 1024 * 1024;
  const page = await embedRelativeHtmlAssets(html, assets?.documentPath ?? path, async ({ path: source, kind }) => {
    const ext = /\.([a-z0-9]+)$/iu.exec(source)?.[1]?.toLowerCase() ?? "";
    // Ordinary Drive pages keep their own scripts and styles. A copied document
    // may supply a registered stylesheet, but never adds an executable sibling.
    const text = kind === "text" && (ext === "css" || (!published && /^(?:js|mjs)$/u.test(ext)));
    const mime = types[ext];
    if ((!text && (kind === "text" || !mime)) || !current() || !remaining) return null;
    const linked = assets ? await assets.asset(source) : source.replace(/^\/+/, "");
    if (!linked || !current() || !remaining) return null;
    const file = await readDriveFile(linked, text && !published ? 16 * 1024 * 1024 : Math.min(remaining, 4 * 1024 * 1024));
    if (!current() || file.truncated) return null;
    if (text && !published) return new TextDecoder().decode(file.bytes);
    if (file.bytes.length > remaining) return null;
    remaining -= file.bytes.length;
    if (text) return new TextDecoder().decode(file.bytes);
    media = true;
    return `data:${mime};base64,${bytesToBase64(file.bytes)}`;
  }, signal);
  if (!current()) return html;
  // Keep the ordinary document interactive if we didn't insert any private media.
  if (!media) return published ? html : page;
  return sandbox(page);
}
